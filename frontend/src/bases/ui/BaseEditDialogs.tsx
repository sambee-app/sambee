import { Button } from "@mui/material";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ResponsiveDialogShell } from "../../components/Dialog/ResponsiveDialogShell";
import NameInputDialog from "../../components/FileBrowser/NameInputDialog";
import { settingsUtilityButtonSx } from "../../components/Settings/settingsButtonStyles";
import { viewerFullscreenContainer } from "../../components/Viewer/viewerSurfaces";
import { unusedViewName } from "../editBase";
import type { ViewEdits } from "./useViewEdits";
import { propertyColumn } from "./viewOptions";

/** A change of the base that needs a name or a confirmation. */
export type EditQuestion =
  | { type: "add-view" | "duplicate-view" | "rename-view" | "delete-view" }
  /** `name` is the current name. */
  | { type: "rename-column"; columnId: string; name: string };

interface BaseEditDialogsProps {
  question: EditQuestion | null;
  edits: ViewEdits;
  onClose: () => void;
  /** The dialog is gone. */
  onClosed: () => void;
  /** `name` is empty for a deleted view, and for a column that gets its original name again. */
  onAnswer: (question: EditQuestion, name: string) => void;
}

/** Asks for the name of a view or of a column, and asks before a view is deleted. */
export function BaseEditDialogs({ question, edits, onClose, onClosed, onAnswer }: BaseEditDialogsProps) {
  const { t } = useTranslation();
  // Keep the content during the closing transition. During this time, the base already has its new content.
  const [shown, setShown] = useState<{ question: EditQuestion; edits: ViewEdits } | null>(null);
  if (question && question !== shown?.question) setShown({ question, edits });
  if (!shown) return null;
  const { base, view } = question ? edits : shown.edits;
  const asked = shown.question;
  const answer = (name: string) => {
    onAnswer(asked, name);
    onClose();
  };
  const shared = {
    open: question !== null,
    onClose,
    container: viewerFullscreenContainer,
    disableRestoreFocus: true,
    onTransitionExited: () => {
      setShown(null);
      onClosed();
    },
  };

  if (asked.type === "delete-view") {
    return (
      <ResponsiveDialogShell
        {...shared}
        title={t("bases.viewSettings.views.deleteTitle", { name: view.name })}
        description={t("bases.viewSettings.views.deleteDescription")}
        maxWidth="xs"
        actions={
          <>
            <Button onClick={onClose} autoFocus variant="outlined" sx={settingsUtilityButtonSx}>
              {t("common.actions.cancel")}
            </Button>
            <Button onClick={() => answer("")} color="error" variant="contained">
              {t("common.actions.delete")}
            </Button>
          </>
        }
      >
        {null}
      </ResponsiveDialogShell>
    );
  }

  const nameDialog = { ...shared, normalize: (name: string) => name.trim(), onConfirm: answer };
  if (asked.type === "rename-column") {
    const originalName = propertyColumn(t, {}, asked.columnId).label;
    return (
      <NameInputDialog
        {...nameDialog}
        title={t("bases.column.rename")}
        inputLabel={t("bases.viewSettings.columnName")}
        helperText={t("bases.viewSettings.columnNameHint", { name: originalName })}
        initialValue={asked.name}
        submitLabel={t("common.actions.rename")}
        validate={() => null}
        onConfirm={(name) => answer(name === originalName ? "" : name)}
      />
    );
  }
  const isRename = asked.type === "rename-view";
  const validate = (name: string) => {
    if (!name) return t("bases.viewSettings.views.nameEmpty");
    const isUsed = base.views?.some((other) => other.name === name && !(isRename && other === view));
    return isUsed ? t("bases.viewSettings.views.nameExists", { name }) : null;
  };
  const initialNames = {
    "rename-view": view.name,
    "duplicate-view": unusedViewName(base, view.name),
    "add-view": unusedViewName(base, t("bases.viewSettings.views.defaultName")),
  };
  const titles = {
    "rename-view": t("bases.viewSettings.views.rename"),
    "duplicate-view": t("bases.viewSettings.views.duplicate"),
    "add-view": t("bases.viewSettings.views.add"),
  };
  return (
    <NameInputDialog
      {...nameDialog}
      title={titles[asked.type]}
      inputLabel={t("bases.viewSettings.views.name")}
      initialValue={initialNames[asked.type]}
      submitLabel={t(isRename ? "common.actions.rename" : "common.actions.create")}
      validate={validate}
    />
  );
}
