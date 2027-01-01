import { Button, Dialog } from "@mui/material";
import type React from "react";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { keepBase } from "../../bases/keptBase";
import { baseTitle, fileName } from "../../bases/noteFiles";
import { NotesBaseSource } from "../../bases/notesBaseSource";
import { BaseView } from "../../bases/ui/BaseView";
import { useBaseEditing } from "../../bases/ui/useBaseEditing";
import { useUnsavedCellsGuard } from "../../bases/ui/useUnsavedCellsGuard";
import { useViewerDocumentTitle } from "../../hooks/useViewerDocumentTitle";
import { useContentProviderRegistry } from "../../pages/FileBrowser/contentProviders";
import { findViewerId } from "../../pages/FileBrowser/viewerPreferences";
import type { ViewerComponentProps } from "../../utils/FileTypeRegistry";
import { ResponsiveDialogShell } from "../Dialog/ResponsiveDialogShell";
import { settingsUtilityButtonSx } from "../Settings/settingsButtonStyles";
import { FileConflictDialog, UnsavedChangesDialog } from "./ViewerEditDialogs";
import { ViewerNotifications } from "./ViewerNotifications";
import { viewerFullscreenContainer } from "./viewerSurfaces";

/** Shows a `.base` file as a table. The parent must create a new viewer for another file. */
export default function BaseViewer({
  connectionId,
  path,
  isReadOnly,
  isTransitioning = false,
  isReplacement = false,
  onClose,
  navigation,
}: ViewerComponentProps) {
  const { t } = useTranslation();
  const registry = useContentProviderRegistry();
  const [{ location, source, view }] = useState(() => {
    const opened = { connectionId, path };
    return keepBase(opened, () => new NotesBaseSource(opened, registry));
  });
  const [openProblem, setOpenProblem] = useState<{ message: string } | null>(null);
  const title = baseTitle(path);
  useViewerDocumentTitle(fileName(path), title);
  const guard = useUnsavedCellsGuard(source, navigation?.onGuardChange);
  const { editing, notices, question, conflict } = useBaseEditing({
    location,
    source,
    readOnly: isReadOnly ?? false,
    navigation,
    onGuardChange: guard.onEditGuardChange,
    busy: isTransitioning,
  });

  const openFile = async (file: string) => {
    const viewerId = await findViewerId(file);
    if (viewerId) navigation?.onOpenFile?.({ connectionId, path: file, viewerId });
    else setOpenProblem({ message: t("viewer.links.noViewer", { name: fileName(file) }) });
  };
  const ignoreKeys = useCallback(
    (event: React.KeyboardEvent) => {
      if (isTransitioning && event.key !== "Escape") event.stopPropagation();
    },
    [isTransitioning]
  );

  return (
    <Dialog
      open
      fullScreen
      aria-busy={isTransitioning}
      transitionDuration={isReplacement ? 0 : undefined}
      // `onClose` is not necessary: the view handles Escape itself, because this key can also close the search field.
      disableRestoreFocus
      slotProps={{
        paper: { "aria-label": title, onKeyDownCapture: ignoreKeys, sx: { pointerEvents: isTransitioning ? "none" : undefined } },
      }}
    >
      <BaseView
        title={title}
        source={source}
        readOnly={isReadOnly}
        editing={editing}
        memory={view}
        busy={isTransitioning}
        openProblem={openProblem}
        onClose={onClose}
        onOpenNote={(file) => void openFile(file)}
        onOpenAsText={() => navigation?.onOpenFile?.({ connectionId, path, viewerId: "text" })}
        onUpdateCompanion={navigation?.onOpenLocalDrivesSettings}
      />
      <ResponsiveDialogShell
        open={guard.failedCount > 0}
        onClose={guard.stay}
        container={viewerFullscreenContainer}
        title={t("bases.leave.title")}
        description={t("bases.leave.description", { count: guard.failedCount })}
        maxWidth="xs"
        actions={
          <>
            <Button onClick={guard.stay} autoFocus variant="outlined" sx={settingsUtilityButtonSx}>
              {t("common.actions.cancel")}
            </Button>
            <Button onClick={guard.discardAndLeave} color="error" variant="contained">
              {t("common.actions.discard")}
            </Button>
          </>
        }
      >
        {null}
      </ResponsiveDialogShell>
      <ViewerNotifications notices={notices} suppressed={question.open || conflict.open} />
      <UnsavedChangesDialog {...question} />
      <FileConflictDialog {...conflict} />
    </Dialog>
  );
}
